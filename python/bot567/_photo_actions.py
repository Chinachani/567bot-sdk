"""Build and check the controls attached to a single plugin photo."""

import unicodedata
from collections.abc import Sequence

from .v2 import runtime_pb2 as wire


def _line(text: str, limit: int) -> bool:
    return (len(text) <= limit and bool(text.strip())
            and all(c == "\u200d" or unicodedata.category(c) not in {"Cc", "Cf", "Cs", "Zl", "Zp"} for c in text))


def validate_photo_actions(actions: wire.PhotoActions, commands: Sequence[str] | None = None) -> None:
    if not isinstance(actions, wire.PhotoActions) or not 1 <= len(actions.rows) <= 8:
        raise ValueError("Expected 1 to 8 photo action rows")
    if actions.caption and not _line(actions.caption, 128):
        raise ValueError("Invalid photo caption")
    if actions.action_ttl_seconds > 300:
        raise ValueError("Invalid photo action lifetime")
    count = 0
    for row in actions.rows:
        if not 1 <= len(row.cells) <= 4:
            raise ValueError("Expected 1 to 4 actions per row")
        for cell in row.cells:
            count += 1
            if count > 24 or cell.prefill or not cell.HasField("action") or not _line(cell.text, 32):
                raise ValueError("Invalid photo action cell")
            action = cell.action
            command = action.command
            if not _line(command, 254 if action.prompt else 256) or command.strip() != command:
                raise ValueError("Invalid photo action command")
            if commands is not None and command.partition(" ")[0] not in commands:
                raise ValueError("Unregistered photo action command")
            if action.prompt and (action.separate_reply or not _line(action.prompt, 64)):
                raise ValueError("Invalid photo action prompt")
            if count == actions.reply_action and not action.prompt:
                raise ValueError("reply_action must select a prompt")
    if actions.reply_action > count:
        raise ValueError("reply_action is out of range")


def photo_actions(rows: Sequence[Sequence[wire.Cell]], *, caption: str = "",
                  reply_action: int = 0, action_ttl_seconds: int = 0) -> wire.PhotoActions:
    """Select a prompt by its one-based row-major index, or zero for no direct reply."""
    if (not isinstance(caption, str) or type(reply_action) is not int
            or type(action_ttl_seconds) is not int):
        raise ValueError("Invalid photo action options")
    if not isinstance(rows, Sequence) or not 1 <= len(rows) <= 8:
        raise ValueError("Expected 1 to 8 photo action rows")
    actions = wire.PhotoActions(caption=caption, reply_action=reply_action,
                                action_ttl_seconds=action_ttl_seconds)
    for row in rows:
        if (not isinstance(row, Sequence) or not 1 <= len(row) <= 4
                or not all(isinstance(cell, wire.Cell) for cell in row)):
            raise ValueError("Expected photo action cells")
        actions.rows.add(cells=row)
    validate_photo_actions(actions)
    return actions
